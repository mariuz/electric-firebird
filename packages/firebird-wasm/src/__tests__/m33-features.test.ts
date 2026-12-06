/**
 * m33-features.test.ts – End-to-End Real-WASM Integration Suite for M33:
 *   1. Collaborative Rich-Text (`RGA`) & Nested JSON (`OR-Map`) Document CRDTs
 *      (`createCollaborativeDoc`, `FB_CRDT_DOCS$`, `createRichCrdtConflictResolver`)
 *   2. Zero-Dependency Apache Parquet (`PAR1`) Columnar Reader/Writer, Row-Group
 *      `min`/`max` Pushdown, Virtual Table & CLI (`export-parquet`, `import-parquet`)
 *   3. PostgreSQL `pgwire` v3 `COPY FROM STDIN` / `COPY TO STDOUT` (CSV, TSV & Binary
 *      `PGCOPY`) + `pg_catalog` (`pg_namespace`, `pg_class`, `pg_attribute`, `pg_index`)
 *   4. Declarative Postgres-Style Row-Level Security Engine (`createRlsPolicyEngine`,
 *      `FB_RLS_POLICIES$` PSQL `BEFORE` Trigger + `SELECT` Rewriting)
 *   5. Distributed Two-Phase Commit (`2PC` Coordinator, `FB_2PC_TX$`, Crash Recovery)
 *      & Compensating Saga Orchestrator (`executeSaga`) + `< 1,000`-Line Modularity
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../open-database';
import {
  createCollaborativeDoc,
  createInMemoryCrdtDoc,
  createRichCrdtConflictResolver,
  fetchPersistedCrdtDocs,
} from '../crdt-doc';
import {
  PARQUET_MAGIC,
  createParquetVirtualTableProvider,
  exportParquet,
  loadParquet,
  readParquet,
  writeParquet,
} from '../parquet';
import {
  PG_PROTOCOL_V3,
  createPgWireSession,
  encodePgCopyBinaryTuples,
  decodePgCopyBinaryTuples,
} from '../pgwire';
import {
  createRlsPolicyEngine,
  fetchPersistedRlsPolicies,
} from '../rls-policy';
import {
  createDatabaseParticipant,
  createTwoPhaseCommitCoordinator,
  executeSaga,
} from '../distributed-tx';
import { runCli } from '../cli';

import { existsSync as wasmFileExists } from 'node:fs';
import { resolve as resolveWasmPath } from 'node:path';

// The engine's tests need the no-threads WASM build (packages/firebird-wasm/wasm/build.sh); without
// it, as in CI's unit-test job, they are skipped, as in m18–m20.
const HAS_ST_WASM = wasmFileExists(resolveWasmPath(__dirname, '../../dist/wasm/firebird-embedded-st.js'));

const textEnc = new TextEncoder();
const textDec = new TextDecoder();

function buildStartupFrame(): Uint8Array {
  const body = textEnc.encode('user\0postgres\0database\0appdb\0\0');
  const out = new Uint8Array(8 + body.byteLength);
  const dv = new DataView(out.buffer);
  dv.setInt32(0, 8 + body.byteLength, false);
  dv.setInt32(4, PG_PROTOCOL_V3, false);
  out.set(body, 8);
  return out;
}

function buildClientMsg(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.byteLength);
  out[0] = type.charCodeAt(0);
  new DataView(out.buffer).setInt32(1, 4 + payload.byteLength, false);
  out.set(payload, 5);
  return out;
}

function parseServerMsgs(buf: Uint8Array): Array<{ type: string; body: Uint8Array }> {
  const out: Array<{ type: string; body: Uint8Array }> = [];
  let off = 0;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  while (off + 5 <= buf.byteLength) {
    const t = String.fromCharCode(buf[off]!);
    const len = dv.getInt32(off + 1, false);
    if (off + 1 + len > buf.byteLength) break;
    out.push({ type: t, body: buf.subarray(off + 5, off + 1 + len) });
    off += 1 + len;
  }
  return out;
}

describe('M33: Collaborative RGA/OR-Map CRDTs, Apache Parquet PAR1, pgwire COPY + pg_catalog, SQL RLS & 2PC/Saga', () => {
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
    expect(fileCount).toBeGreaterThanOrEqual(215);
    expect(violations).toEqual([]);
  });

  it.skipIf(!HAS_ST_WASM)('M33 Item 1: converges concurrent RGA rich-text & OR-Map JSON edits, preserves relative cursors & persists FB_CRDT_DOCS$', async () => {
    const db = await openDatabase('memory://m33_crdt');
    try {
      const peerA = await createCollaborativeDoc(db, { docId: 'doc-design', peerId: 'alice' });
      const peerB = createInMemoryCrdtDoc('doc-design', 'bob');

      peerA.text('body').insert(0, 'Firebird WASM');
      peerA.setPath('meta.tags.sync', true);
      peerA.setPath('meta.owner', 'Alice');

      // Sync baseline to Bob
      peerB.applyUpdate(peerA.encodeUpdateSince());
      expect(peerB.text('body').toString()).toBe('Firebird WASM');

      // Anchor a relative cursor right before 'WASM' (index 9) on Bob
      const cursorAtWasm = peerB.text('body').createRelativeCursor(9, 'before');

      // Concurrent edits:
      // Alice inserts '5.0 ' at index 9 ("Firebird 5.0 WASM") and deletes `meta.tags.sync`
      peerA.text('body').insert(9, '5.0 ', { bold: true });
      peerA.deletePath('meta.tags.sync');

      // Concurrently, Bob prepends 'Embedded ' at index 0 AND concurrently sets `meta.tags.sync = 'realtime'`
      // Under OR-Map observed-remove semantics, Bob's unobserved write survives Alice's concurrent delete!
      peerB.text('body').insert(0, 'Embedded ');
      peerB.setPath('meta.tags.sync', 'realtime');

      const deltaFromA = peerA.encodeUpdateSince(peerB.encodeStateVector());
      const deltaFromB = peerB.encodeUpdateSince(peerA.encodeStateVector());
      peerA.applyUpdate(deltaFromB);
      peerB.applyUpdate(deltaFromA);

      expect(peerA.text('body').toString()).toBe('Embedded Firebird 5.0 WASM');
      expect(peerB.text('body').toString()).toBe('Embedded Firebird 5.0 WASM');
      expect(peerA.toJSON()).toEqual(peerB.toJSON());
      expect(peerA.getPath('meta.tags.sync')).toBe('realtime');

      // Cursor anchored before 'WASM' shifted automatically from 9 -> 22!
      expect(peerB.text('body').resolveRelativeCursor(cursorAtWasm)).toBe(22);
      expect(peerA.text('body').toSpans().some((s) => s.marks['bold'] === true && s.text === '5.0 ')).toBe(true);

      await peerA.save();
      const summaries = await fetchPersistedCrdtDocs(db);
      expect(summaries.length).toBe(1);
      expect(summaries[0]?.docId).toBe('doc-design');
      expect(summaries[0]?.textLength).toBe(26);

      // Verify `createRichCrdtConflictResolver`
      const resolver = createRichCrdtConflictResolver({ DOCS: { OPS_COL: 'crdt-ops' } });
      const d1 = createInMemoryCrdtDoc('c1', 'p1');
      const d2 = createInMemoryCrdtDoc('c1', 'p2');
      d1.text('t').insert(0, 'A');
      d2.text('t').insert(0, 'B');
      const resolution = resolver({
        localRow: { ID: 1, OPS_COL: d1.serializeFullOpsJson() },
        incoming: {
          lsn: 1,
          txId: 1,
          operation: 'UPDATE',
          table: 'DOCS',
          key: { ID: 1 },
          before: null,
          after: { ID: 1, OPS_COL: d2.serializeFullOpsJson() },
          originNode: 'p2',
          hlc: '1:0:p2',
          timestamp: Date.now(),
        },
      });
      expect(typeof resolution === 'object' && resolution.action === 'merge').toBe(true);
    } finally {
      await db.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M33 Item 2: writes & reads GZIP Apache Parquet (`PAR1`) with dictionary encoding, row-group min/max pushdown, virtual table & CLI', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({
      ID: i + 1,
      REGION: i < 6 ? 'EU' : 'APAC',
      SCORE: (i + 1) * 10.5,
      ACTIVE: i % 2 === 0,
      NOTE: i === 3 ? null : `row-${i + 1}`,
    }));

    const bytes = await writeParquet(rows, {
      rowGroupSize: 4, // 3 row groups: [1..4], [5..8], [9..12]
      compression: 'GZIP',
    });
    expect(bytes.subarray(0, 4)).toEqual(PARQUET_MAGIC);
    expect(bytes.subarray(bytes.byteLength - 4)).toEqual(PARQUET_MAGIC);

    // Row-group pushdown: `ID > 9` skips row groups 0 ([1..4]) & 1 ([5..8]), reading only row group 2 ([9..12])!
    const pushed = await readParquet(bytes, {
      columns: ['ID', 'REGION', 'NOTE'],
      rowGroupFilter: { column: 'ID', op: '>', value: 9 },
    });
    expect(pushed.totalRows).toBe(12);
    expect(pushed.rowGroupsSkipped).toBe(2);
    expect(pushed.rowGroupsRead).toBe(1);
    expect(pushed.rows.map((r) => r['ID'])).toEqual([10, 11, 12]);

    const db = await openDatabase('memory://m33_parquet');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-parquet-'));
    try {
      const loaded = await loadParquet(db, 'SALES_PARQUET', bytes, {
        createTable: true,
        primaryKey: 'ID',
      });
      expect(loaded.insertedRows).toBe(12);

      const exported = await exportParquet(
        db,
        `SELECT ID, REGION FROM SALES_PARQUET WHERE REGION = 'EU' ORDER BY ID ASC`,
      );
      const reRead = await readParquet(exported);
      expect(reRead.rows.length).toBe(6);

      // Virtual table provider check
      const vtRows = await createParquetVirtualTableProvider(exported)();
      expect(vtRows.length).toBe(6);

      // CLI `export-parquet` & `import-parquet` against a local `.fdb` file
      const fdbPath = path.join(tmpDir, 'cli_pq.fdb');
      const pqPath = path.join(tmpDir, 'out.parquet');
      await runCli(['query', fdbPath, 'CREATE TABLE T_PQ (ID INT NOT NULL PRIMARY KEY, NAME VARCHAR(32))']);
      await runCli(['query', fdbPath, `INSERT INTO T_PQ VALUES (1, 'parquet-cli')`]);

      let cliOut = '';
      const expCode = await runCli(
        ['export-parquet', fdbPath, 'SELECT ID, NAME FROM T_PQ', '--out', pqPath, '--gzip'],
        { stdout: (t) => (cliOut += t) },
      );
      expect(expCode).toBe(0);
      expect(fs.existsSync(pqPath)).toBe(true);

      const impCode = await runCli(
        ['import-parquet', fdbPath, 'T_PQ_COPY', '--in', pqPath, '--create-table', '--pk', 'ID'],
        { stdout: (t) => (cliOut += t) },
      );
      expect(impCode).toBe(0);
      expect(cliOut).toContain('Imported 1 Parquet row(s)');
    } finally {
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.skipIf(!HAS_ST_WASM)('M33 Item 3: streams PostgreSQL `pgwire` v3 `COPY FROM STDIN` / `COPY TO STDOUT` (CSV & binary `PGCOPY`) and queries `pg_catalog`', async () => {
    // Round-trip `PGCOPY\n\xff\r\n\0` binary tuple codec
    const binBytes = encodePgCopyBinaryTuples([
      [1, 'alpha'],
      [2, null],
    ]);
    expect(decodePgCopyBinaryTuples(binBytes)).toEqual([
      [1, 'alpha'],
      [2, null],
    ]);

    const db = await openDatabase('memory://m33_pgcopy');
    try {
      await db.exec(
        'CREATE TABLE METRICS (ID INTEGER NOT NULL PRIMARY KEY, TAG VARCHAR(64), VAL INTEGER)',
      );
      const session = createPgWireSession(db);
      await session.feed(buildStartupFrame());

      // 1. COPY METRICS (id, tag, val) FROM STDIN WITH (FORMAT csv, HEADER)
      const copyInQ = buildClientMsg(
        'Q',
        textEnc.encode('COPY metrics (id, tag, val) FROM STDIN WITH (FORMAT csv, HEADER)\0'),
      );
      const step1 = parseServerMsgs((await session.feed(copyInQ)).response);
      expect(step1[0]?.type).toBe('G'); // CopyInResponse

      const csvPayload = textEnc.encode('id,tag,val\n10,"cpu,eu",85\n11,mem,42\n');
      const step2 = parseServerMsgs(
        (
          await session.feed(
            new Uint8Array([
              ...buildClientMsg('d', csvPayload),
              ...buildClientMsg('c', new Uint8Array(0)),
            ]),
          )
        ).response,
      );
      expect(step2.some((m) => m.type === 'C' && textDec.decode(m.body).includes('COPY 2'))).toBe(true);
      expect(step2.at(-1)?.type).toBe('Z');

      // 2. COPY (SELECT ID, TAG FROM METRICS ORDER BY ID) TO STDOUT WITH (FORMAT csv, HEADER)
      const copyOutQ = buildClientMsg(
        'Q',
        textEnc.encode('COPY (SELECT ID, TAG FROM METRICS ORDER BY ID) TO STDOUT WITH (FORMAT csv, HEADER)\0'),
      );
      const outMsgs = parseServerMsgs((await session.feed(copyOutQ)).response);
      expect(outMsgs[0]?.type).toBe('H'); // CopyOutResponse
      const copyDataStr = outMsgs
        .filter((m) => m.type === 'd')
        .map((m) => textDec.decode(m.body))
        .join('');
      expect(copyDataStr).toBe('id,tag\n10,"cpu,eu"\n11,mem\n');
      expect(outMsgs.some((m) => m.type === 'c')).toBe(true); // CopyDone

      // 3. `pg_catalog.pg_class` & `pg_catalog.pg_namespace` GUI introspection
      const catMsgs = parseServerMsgs(
        (await session.feed(buildClientMsg('Q', textEnc.encode('SELECT relname FROM pg_catalog.pg_class\0'))))
          .response,
      );
      const catText = catMsgs
        .filter((m) => m.type === 'D')
        .map((m) => textDec.decode(m.body))
        .join(' ');
      expect(catText).toContain('metrics');
    } finally {
      await db.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M33 Item 4: enforces declarative SQL Row-Level Security (`FB_RLS_POLICIES$`) on both PSQL `BEFORE` writes and rewritten `SELECT` queries', async () => {
    const db = await openDatabase('memory://m33_rls');
    try {
      await db.exec(`
        CREATE TABLE DOCUMENTS (
          ID INTEGER NOT NULL PRIMARY KEY,
          TENANT_ID VARCHAR(32) NOT NULL,
          TITLE VARCHAR(128) NOT NULL
        )
      `);

      const rls = await createRlsPolicyEngine(db);
      await rls.createPolicy({
        name: 'tenant_rls_policy',
        table: 'DOCUMENTS',
        command: 'ALL',
        usingExpr: "TENANT_ID = current_setting('app.tenant_id')",
      });

      // Set session context to tenant 'acme'
      await rls.setSessionContext({ tenantId: 'acme', userId: 'u1', role: 'authenticated' });
      await db.execute(`INSERT INTO DOCUMENTS VALUES (1, 'acme', 'Acme Roadmap')`);

      // Raw SQL INSERT for 'globex' while session is 'acme' MUST be blocked inside Firebird by `FB_RLS_TRG$`!
      await expect(
        db.execute(`INSERT INTO DOCUMENTS VALUES (2, 'globex', 'Cross-Tenant Spoof')`),
      ).rejects.toThrow(/FB_RLS_DENIED\$|violates row-level security/i);

      // Admin `BYPASSRLS` role can seed multi-tenant rows
      await rls.setSessionContext({ role: 'BYPASSRLS' });
      await db.execute(`INSERT INTO DOCUMENTS VALUES (2, 'globex', 'Globex Secret')`);

      // Switch back to 'acme': `rls.query` only sees 'acme' rows AND raw SQL DELETE of 'globex' row fails!
      await rls.setSessionContext({ tenantId: 'acme', role: 'authenticated' });
      const visible = await rls.query('SELECT ID, TITLE FROM DOCUMENTS ORDER BY ID');
      expect(visible.rows).toEqual([{ ID: 1, TITLE: 'Acme Roadmap' }]);

      await expect(
        db.execute(`DELETE FROM DOCUMENTS WHERE ID = 2`),
      ).rejects.toThrow(/FB_RLS_DENIED\$|violates row-level security/i);

      const persisted = await fetchPersistedRlsPolicies(db);
      expect(persisted.length).toBe(1);
      expect(persisted[0]?.name).toBe('tenant_rls_policy');
    } finally {
      await db.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M33 Item 5: executes atomic cross-DB Two-Phase Commit (`2PC`), recovers in-doubt transactions & runs compensating Sagas', async () => {
    const coordDb = await openDatabase('memory://m33_coord');
    const shardA = await openDatabase('memory://m33_shard_a');
    const shardB = await openDatabase('memory://m33_shard_b');

    try {
      await shardA.exec('CREATE TABLE ACCOUNTS (ID INTEGER NOT NULL PRIMARY KEY, BAL INTEGER NOT NULL)');
      await shardB.exec('CREATE TABLE ACCOUNTS (ID INTEGER NOT NULL PRIMARY KEY, BAL INTEGER NOT NULL)');
      await shardA.execute('INSERT INTO ACCOUNTS VALUES (1, 500)');
      await shardB.execute('INSERT INTO ACCOUNTS VALUES (2, 100)');

      const coordinator = await createTwoPhaseCommitCoordinator(coordDb);

      // 1. Successful cross-shard transfer (-200 on Shard A, +200 on Shard B)
      const okTx = await coordinator.executeDistributed([
        createDatabaseParticipant('shard_a', shardA, {
          statements: [{ sql: 'UPDATE ACCOUNTS SET BAL = BAL - 200 WHERE ID = 1' }],
          validate: async (db) => {
            const r = await db.query<{ BAL: number }>('SELECT BAL FROM ACCOUNTS WHERE ID = 1');
            return (r.rows[0]?.BAL ?? 0) >= 200;
          },
        }),
        createDatabaseParticipant('shard_b', shardB, {
          statements: [{ sql: 'UPDATE ACCOUNTS SET BAL = BAL + 200 WHERE ID = 2' }],
        }),
      ]);
      expect(okTx.committed).toBe(true);

      // 2. Aborted cross-shard transfer when Shard A validation votes false (-999 > 300)
      const abortTx = await coordinator.executeDistributed([
        createDatabaseParticipant('shard_a', shardA, {
          statements: [{ sql: 'UPDATE ACCOUNTS SET BAL = BAL - 999 WHERE ID = 1' }],
          validate: async (db) => {
            const r = await db.query<{ BAL: number }>('SELECT BAL FROM ACCOUNTS WHERE ID = 1');
            return (r.rows[0]?.BAL ?? 0) >= 999;
          },
        }),
        createDatabaseParticipant('shard_b', shardB, {
          statements: [{ sql: 'UPDATE ACCOUNTS SET BAL = BAL + 999 WHERE ID = 2' }],
        }),
      ]);
      expect(abortTx.committed).toBe(false);
      expect(abortTx.state).toBe('ABORTED');

      const balA = await shardA.query<{ BAL: number }>('SELECT BAL FROM ACCOUNTS WHERE ID = 1');
      const balB = await shardB.query<{ BAL: number }>('SELECT BAL FROM ACCOUNTS WHERE ID = 2');
      expect(balA.rows[0]?.BAL).toBe(300);
      expect(balB.rows[0]?.BAL).toBe(300);

      // 3. Crash recovery of an in-doubt `COMMITTING` transaction in `FB_2PC_TX$`
      const pRecover = createDatabaseParticipant('shard_b', shardB, {
        statements: [{ sql: 'UPDATE ACCOUNTS SET BAL = BAL + 50 WHERE ID = 2' }],
      });
      await pRecover.prepare('tx_indoubt_1');
      await coordDb.execute(
        `INSERT INTO "FB_2PC_TX$" ("TX_ID", "TX_STATE", "PARTICIPANTS_JSON", "ERROR_MSG", "UPDATED_AT_MS")
         VALUES ('tx_indoubt_1', 'COMMITTING', '["shard_b"]', NULL, ?)`,
        [Date.now()],
      );
      const recRes = await coordinator.recoverPending([pRecover]);
      expect(recRes.recoveredCommitted).toEqual(['tx_indoubt_1']);
      const balBAfterRec = await shardB.query<{ BAL: number }>('SELECT BAL FROM ACCOUNTS WHERE ID = 2');
      expect(balBAfterRec.rows[0]?.BAL).toBe(350);

      // 4. Compensating Saga (`executeSaga`) reverses completed steps on downstream failure
      const log: string[] = [];
      const sagaRes = await executeSaga(
        [
          {
            name: 'reserve_inventory',
            run: async (ctx: { reserved: number }) => {
              ctx.reserved += 1;
              log.push('run:reserve');
              return 'res_1';
            },
            compensate: async (ctx) => {
              ctx.reserved -= 1;
              log.push('comp:reserve');
            },
          },
          {
            name: 'charge_card',
            run: async () => {
              log.push('run:charge');
              return 'chg_1';
            },
            compensate: async () => {
              log.push('comp:charge');
            },
          },
          {
            name: 'ship_parcel',
            run: async () => {
              throw new Error('Carrier API down');
            },
            compensate: async () => {
              log.push('comp:ship');
            },
          },
        ],
        { reserved: 0 },
      );

      expect(sagaRes.status).toBe('compensated');
      expect(sagaRes.compensatedSteps).toEqual(['charge_card', 'reserve_inventory']);
      expect(sagaRes.context.reserved).toBe(0);
      expect(log).toEqual(['run:reserve', 'run:charge', 'comp:charge', 'comp:reserve']);
    } finally {
      await shardB.close();
      await shardA.close();
      await coordDb.close();
    }
  });
});
